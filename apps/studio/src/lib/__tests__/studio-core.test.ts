import { createHash as nodeCreateHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalizeJson, sha256Hex } from '@archwayai/flows-config';
import { BUILTIN_ESTATE_MANIFESTS, computeToolDigest, listFlowTemplates, type ExtensionManifest } from '@archwayai/flows-extensions';
import {
  FlowsApiClient,
  ReplayConflictError,
  buildActionLedgerUrl,
  buildConnectKeysUrl,
} from '../api-client';
import { createHash as browserCreateHash } from '../browser-shims/node-crypto';
import {
  applyAutoLayoutToFlow,
  computeAutoLayout,
  flowToReactFlow,
  getOutputPortsForNode,
  isValidPortConnection,
  reactFlowToFlow,
  STEP_FOOTPRINT_HEIGHT,
  STEP_FOOTPRINT_WIDTH,
} from '../graph';
import {
  canRedo,
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory,
} from '../history';
import {
  buildNodePalette,
  createNodeFromPaletteItem,
  filterNodePalette,
  generateUniqueNodeId,
} from '../palette';
import { createStandaloneDataSource } from '../standalone-catalog';
import type { StudioFlow } from '../types';
import { validateStudioFlow } from '../validation';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');

const EXAMPLE_FLOW_PATHS = [
  'examples/commerce-order-review.flow.json',
  'examples/extensions/commerce-unfulfilled-order-followup.flow.json',
  'examples/extensions/subscriptions-dunning-escalation.flow.json',
  'examples/extensions/reviews-sla-escalation.flow.json',
] as const;

function loadExampleFlow(relativePath: string): StudioFlow {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, relativePath), 'utf8')) as StudioFlow;
}

describe('Studio graph conversion and lossless round-trip', () => {
  it.each(EXAMPLE_FLOW_PATHS)(
    'round-trips %s with byte-identical canonical JSON and content_sha256',
    relativePath => {
      const original = loadExampleFlow(relativePath);
      const { nodes, edges } = flowToReactFlow(original);
      const restored = reactFlowToFlow(nodes, edges, original);

      const originalCanonical = canonicalizeJson(original);
      const restoredCanonical = canonicalizeJson(restored);
      expect(restoredCanonical).toBe(originalCanonical);
      expect(sha256Hex(restoredCanonical)).toBe(sha256Hex(originalCanonical));
    },
  );

  it('preserves sticky notes, saved positions, and unknown extension properties across round-trip', () => {
    const base = loadExampleFlow('examples/commerce-order-review.flow.json');
    const enriched: StudioFlow = {
      ...base,
      trigger: {
        ...base.trigger,
        x_custom_trigger_meta: { source: 'partner-ingress', retries: 2 },
      },
      nodes: [
        {
          ...base.nodes[0]!,
          onError: { strategy: 'route', maxAttempts: 2 },
          x_vendor_hint: { badge: 'priority' },
        },
        ...base.nodes.slice(1),
      ],
      ui: {
        positions: {
          on_order_created: { x: 10, y: 20 },
          check_preorder_or_first: { x: 420, y: 20 },
        },
        notes: [
          { id: 'note_1', text: 'Reviewed by ops team', x: 64, y: 280 },
        ],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    };

    const rf = flowToReactFlow(enriched);
    expect(rf.nodes.some(node => node.id === '__note__:note_1')).toBe(true);
    const branchNode = rf.nodes.find(node => node.id === 'check_preorder_or_first');
    expect(branchNode?.data.ports).toEqual(['true', 'false', 'error']);

    const restored = reactFlowToFlow(rf.nodes, rf.edges, enriched);
    expect(canonicalizeJson(restored)).toBe(canonicalizeJson(enriched));
    expect(sha256Hex(canonicalizeJson(restored))).toBe(sha256Hex(canonicalizeJson(enriched)));
  });

  it('computes ports for switch, parallel, hold_until, for_each, and onError route', () => {
    expect(getOutputPortsForNode({ id: 'sw', type: 'switch', cases: ['vip', { port: 'standard' }] })).toEqual([
      'vip',
      'standard',
      'default',
    ]);
    expect(getOutputPortsForNode({ id: 'par', type: 'parallel', branches: ['a', 'b'] })).toEqual([
      'a',
      'b',
    ]);
    expect(
      getOutputPortsForNode({ id: 'par2', type: 'parallel', branches: [{ name: 'left' }, { port: 'right' }] }),
    ).toEqual(['left', 'right']);
    expect(getOutputPortsForNode({ id: 'hold', type: 'hold_until' })).toEqual(['matched', 'timeout']);
    expect(getOutputPortsForNode({ id: 'loop', type: 'for_each' })).toEqual(['item', 'done', 'after_loop']);
    expect(
      getOutputPortsForNode({ id: 'step', type: 'connect_tool', onError: { strategy: 'route' } }),
    ).toEqual(['out', 'error']);
  });

  it('validates port connections against trigger targets, self loops, and duplicates', () => {
    const flow = loadExampleFlow('examples/commerce-order-review.flow.json');
    expect(
      isValidPortConnection(
        { source: 'check_preorder_or_first', sourceHandle: 'false', target: 'notify_declined', targetHandle: null },
        flow,
      ),
    ).toBe(true);
    expect(
      isValidPortConnection(
        { source: 'check_preorder_or_first', sourceHandle: 'true', target: 'fetch_order_context', targetHandle: null },
        flow,
      ),
    ).toBe(false);
    expect(
      isValidPortConnection(
        { source: 'notify_declined', sourceHandle: 'out', target: 'on_order_created', targetHandle: null },
        flow,
      ),
    ).toBe(false);
    expect(
      isValidPortConnection(
        { source: 'check_preorder_or_first', sourceHandle: 'approved', target: 'notify_declined', targetHandle: null },
        flow,
      ),
    ).toBe(false);
  });
});

describe('Deterministic DAG auto-layout', () => {
  it.each(EXAMPLE_FLOW_PATHS)(
    'produces deterministic non-overlapping coordinates for %s',
    relativePath => {
      const flow = loadExampleFlow(relativePath);
      const first = computeAutoLayout(flow, { forceLayout: true, direction: 'right' });
      const second = computeAutoLayout(flow, { forceLayout: true, direction: 'right' });
      expect(first).toEqual(second);

      const ids = [flow.trigger.id, ...flow.nodes.map(node => node.id)];
      for (const id of ids) {
        expect(first[id]).toBeDefined();
        expect(Number.isFinite(first[id]!.x)).toBe(true);
        expect(Number.isFinite(first[id]!.y)).toBe(true);
      }

      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const a = first[ids[i]!]!;
          const b = first[ids[j]!]!;
          const overlaps =
            a.x < b.x + STEP_FOOTPRINT_WIDTH &&
            a.x + STEP_FOOTPRINT_WIDTH > b.x &&
            a.y < b.y + STEP_FOOTPRINT_HEIGHT &&
            a.y + STEP_FOOTPRINT_HEIGHT > b.y;
          expect(overlaps).toBe(false);
        }
      }
    },
  );

  it('persists auto-layout coordinates cleanly without dropping sticky notes', () => {
    const base = loadExampleFlow('examples/extensions/reviews-sla-escalation.flow.json');
    const withNotes: StudioFlow = {
      ...base,
      ui: { notes: [{ id: 'n1', text: 'SLA note', x: 10, y: 10 }] },
    };
    const laidOut = applyAutoLayoutToFlow(withNotes);
    expect(laidOut.ui?.notes).toEqual(withNotes.ui?.notes);
    expect(Object.keys(laidOut.ui?.positions ?? {})).toContain('on_event');
    expect(Object.keys(laidOut.ui?.positions ?? {})).toContain('notify_sla');
  });
});

describe('Undo / Redo history stack', () => {
  it('caps history at 50 snapshots (49 past + 1 present) and transitions cleanly', () => {
    let state = createHistory({ step: 0 });
    expect(canUndo(state)).toBe(false);
    expect(canRedo(state)).toBe(false);

    for (let i = 1; i <= 75; i++) {
      state = pushHistory(state, { step: i });
    }
    expect(state.present).toEqual({ step: 75 });
    expect(state.past.length).toBe(49);
    expect(canUndo(state)).toBe(true);
    expect(canRedo(state)).toBe(false);

    state = undoHistory(state);
    expect(state.present).toEqual({ step: 74 });
    expect(canRedo(state)).toBe(true);

    state = redoHistory(state);
    expect(state.present).toEqual({ step: 75 });
    expect(canRedo(state)).toBe(false);

    state = undoHistory(undoHistory(state));
    expect(state.present).toEqual({ step: 73 });
    state = pushHistory(state, { step: 999 });
    expect(canRedo(state)).toBe(false);
    expect(state.present).toEqual({ step: 999 });
  });
});

describe('Live validation indexing', () => {
  it('passes valid example flows with zero errors', () => {
    for (const path of EXAMPLE_FLOW_PATHS) {
      const summary = validateStudioFlow(loadExampleFlow(path));
      expect(summary.ok).toBe(true);
      expect(summary.errorCount).toBe(0);
    }
  });

  it('maps node errors and warnings to exact node IDs', () => {
    const flow = loadExampleFlow('examples/extensions/reviews-sla-escalation.flow.json');
    const broken: StudioFlow = {
      ...flow,
      nodes: [
        ...flow.nodes,
        {
          id: 'orphan_write',
          type: 'connect_tool',
          tool: 'commerce_hold_fulfillment',
          sideEffects: 'non_idempotent',
          args: {},
        },
        {
          id: 'bad_agent',
          type: 'agent',
          allowedTools: [],
          maxSteps: 0,
        },
      ],
    };

    const summary = validateStudioFlow(broken);
    expect(summary.ok).toBe(false);
    expect(summary.errorCount).toBeGreaterThan(0);

    const orphanFindings = summary.findingsByNode.get('orphan_write') ?? [];
    expect(orphanFindings.some(f => f.rule === 'R02_ACYCLIC_AND_REACHABLE')).toBe(true);
    expect(orphanFindings.some(f => f.rule === 'R05_NON_IDEMPOTENT_KEY')).toBe(true);
    expect(orphanFindings.some(f => f.rule === 'R06_CONNECT_TOOL_SCHEMA_PIN')).toBe(true);

    const agentFindings = summary.findingsByNode.get('bad_agent') ?? [];
    expect(agentFindings.some(f => f.rule === 'R08_AGENT_BOUNDS')).toBe(true);
  });
});

describe('Node palette builder and schema pinning', () => {
  it('builds from BUILTIN_ESTATE_MANIFESTS and Connect tools with exact schemaHash pins', () => {
    const customTool = {
      name: 'helpdesk_createTicket',
      description: 'Create a helpdesk support ticket',
      inputSchema: {
        type: 'object' as const,
        properties: {
          subject: { type: 'string' as const },
          priority: { type: 'string' as const, enum: ['low', 'normal', 'high'] },
        },
        required: ['subject'],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    };

    const items = buildNodePalette(
      BUILTIN_ESTATE_MANIFESTS as unknown as readonly ExtensionManifest[],
      [customTool],
    );

    const holdItem = items.find(item => item.toolName === 'commerce_hold_fulfillment');
    expect(holdItem).toBeDefined();
    expect(holdItem?.schemaHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(holdItem?.schemaHash).toBe(
      'sha256:496e4f3502609ca50729dd4604a758495f13f7b4c3cb356fc513cae13adf7e37',
    );

    const connectItem = items.find(item => item.toolName === 'helpdesk_createTicket');
    expect(connectItem).toBeDefined();
    expect(connectItem?.schemaHash).toBe(computeToolDigest(customTool));

    const filtered = filterNodePalette(items, 'helpdesk', 'Connect tools');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.id).toBe('connect:helpdesk_createTicket');

    const nodeId = generateUniqueNodeId('helpdesk_createTicket', ['helpdesk_createticket']);
    expect(nodeId).toBe('helpdesk_createticket_2');

    const created = createNodeFromPaletteItem(connectItem!, nodeId);
    expect(created.id).toBe('helpdesk_createticket_2');
    expect(created.tool).toBe('helpdesk_createTicket');
    expect(created.schemaHash).toBe(computeToolDigest(customTool));
    expect(created.args).toEqual({ subject: '', priority: 'low' });
  });
});

describe('Action Ledger & Connect URL safety builders', () => {
  it('accepts valid HTTPS and loopback HTTP URLs with safe action IDs', () => {
    expect(
      buildActionLedgerUrl('https://ledger.archway.ai/cockpit/', 'act_01JABC-123'),
    ).toBe('https://ledger.archway.ai/cockpit/requests/act_01JABC-123');

    expect(buildActionLedgerUrl('http://localhost:4101', 'act_123')).toBe(
      'http://localhost:4101/requests/act_123',
    );
    expect(buildActionLedgerUrl('http://127.0.0.1:4101/', 'act:99.1')).toBe(
      'http://127.0.0.1:4101/requests/act%3A99.1',
    );
    expect(buildConnectKeysUrl('https://console.archway.ai/')).toBe(
      'https://console.archway.ai/connect/keys',
    );
  });

  it('rejects javascript:, data:, non-loopback http:, credentialed URLs, and unsafe action IDs', () => {
    expect(buildActionLedgerUrl('javascript:alert(1)', 'act_123')).toBeNull();
    expect(buildActionLedgerUrl('data:text/html,hi', 'act_123')).toBeNull();
    expect(buildActionLedgerUrl('http://ledger.example.com', 'act_123')).toBeNull();
    expect(buildActionLedgerUrl('https://user:pass@ledger.example.com', 'act_123')).toBeNull();
    expect(buildActionLedgerUrl('https://ledger.archway.ai?foo=bar', 'act_123')).toBeNull();
    expect(buildActionLedgerUrl('https://ledger.archway.ai', '../admin')).toBeNull();
    expect(buildActionLedgerUrl('https://ledger.archway.ai', 'act/123')).toBeNull();
    expect(buildActionLedgerUrl('https://ledger.archway.ai', 'act 123')).toBeNull();
    expect(buildActionLedgerUrl('https://ledger.archway.ai', '')).toBeNull();
    expect(buildConnectKeysUrl('javascript:alert(1)')).toBeNull();
    expect(buildConnectKeysUrl('http://console.example.com')).toBeNull();
  });
});

describe('Browser SHA-256 shim parity and API client replay handling', () => {
  it('matches Node node:crypto SHA-256 bit-for-bit', () => {
    const vectors = ['', 'hello world', 'archway.flows.definition.v1\0{utf8: "café ✓"}'];
    for (const sample of vectors) {
      const expected = nodeCreateHash('sha256').update(sample, 'utf8').digest('hex');
      const actual = browserCreateHash('sha256').update(sample, 'utf8').digest('hex');
      expect(actual).toBe(expected);
    }

    const multiExpected = nodeCreateHash('sha256').update('part-1:', 'utf8').update(new Uint8Array([1, 2, 3])).digest('hex');
    const multiActual = browserCreateHash('sha256').update('part-1:', 'utf8').update(new Uint8Array([1, 2, 3])).digest('hex');
    expect(multiActual).toBe(multiExpected);
  });

  it('encodes path parameters, attaches Bearer tokens, and surfaces 409 REPLAY_NON_IDEMPOTENT_REFUSED', async () => {
    const calls: { url: string; auth: string | null; body: string | undefined }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(
        JSON.stringify({
          ok: false,
          code: 'REPLAY_NON_IDEMPOTENT_REFUSED',
          blockedNodes: ['hold_order_and_note'],
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    };

    const client = new FlowsApiClient({
      baseUrl: 'https://api.archway.ai/',
      token: 'tok_test_value',
      fetch: mockFetch,
    });

    await expect(client.replayRun('run:special-id', 'approve_hold', false)).rejects.toMatchObject({
      name: 'ReplayConflictError',
      status: 409,
      code: 'REPLAY_NON_IDEMPOTENT_REFUSED',
      blockedNodes: ['hold_order_and_note'],
    });
    expect(calls[0]?.url).toBe('https://api.archway.ai/v1/runs/run%3Aspecial-id/replay');
    expect(calls[0]?.auth).toBe('Bearer tok_test_value');
    expect(calls[0]?.body).toBe(JSON.stringify({ fromNodeId: 'approve_hold', overridePolicy: false }));
    expect(new ReplayConflictError(['x'], {})).toBeInstanceOf(ReplayConflictError);
  });

  it('standalone data source starts with empty runs and executes dry-run simulations', async () => {
    const ds = createStandaloneDataSource();
    const flows = await ds.listFlows();
    const templates = await ds.listTemplates!();
    expect(flows.length).toBe(templates.length);
    expect(templates.length).toBeGreaterThanOrEqual(listFlowTemplates().length);
    expect(await ds.listRuns()).toEqual([]);

    const run = await ds.simulateFlow('reviews-negative-sla-alert');
    expect(run.flowSlug).toBe('reviews-negative-sla-alert');
    expect(run.dryRun).toBe(true);
    expect((await ds.listRuns({ flow: 'reviews-negative-sla-alert' })).length).toBe(1);
  });
});


describe('Adversarial boundary regressions', () => {
  it('rejects unsafe URL segments and insecure base URLs before requests', () => {
    const client = new FlowsApiClient('https://api.example.com');
    for (const value of ['', '.', '..', 'a..b', 'a/b', 'a b']) {
      expect(() => client.getFlow(value)).toThrow();
      expect(() => client.createVersion(value, loadExampleFlow(EXAMPLE_FLOW_PATHS[0]))).toThrow();
      expect(() => client.publishFlow(value)).toThrow();
      expect(() => client.simulateFlow(value)).toThrow();
      expect(() => client.getRun(value)).toThrow();
      expect(() => client.getRunSteps(value)).toThrow();
      expect(() => client.replayRun(value, 'step')).toThrow();
      expect(() => client.replayRun('run', value)).toThrow();
    }
    expect(() => new FlowsApiClient('http://api.example.com')).toThrow();
    expect(() => new FlowsApiClient('https://user:pass@api.example.com')).toThrow();
    expect(() => new FlowsApiClient('https://@api.example.com')).toThrow();
    expect(() => new FlowsApiClient('http://[::1]:4102')).not.toThrow();
    expect(() => new FlowsApiClient('http://localhost:4102')).not.toThrow();
  });

  it('treats untrusted Connect read-only hints as non-idempotent', () => {
    const [tool] = buildNodePalette([], [{ name: 'read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }]).filter(item => item.id === 'connect:read');
    expect(tool?.sideEffects).toBe('non_idempotent');
    expect(createNodeFromPaletteItem({ ...tool!, defaults: { id: 'evil', type: 'evil' } }, 'safe')).toMatchObject({ id: 'safe', type: 'connect_tool' });
  });

  it('distinguishes a trigger from a node with a colliding id', () => {
    const base = loadExampleFlow(EXAMPLE_FLOW_PATHS[0]);
    const flow = { ...base, nodes: [...base.nodes, { id: base.trigger.id, type: 'noop' }] };
    const graph = flowToReactFlow(flow);
    const matches = graph.nodes.filter(node => node.id === base.trigger.id);
    expect(matches.map(node => node.data.kind)).toEqual(['trigger', 'node']);
    expect(reactFlowToFlow(graph.nodes, graph.edges, flow).nodes.at(-1)?.type).toBe('noop');
  });

  it('protects the trigger and handles reserved position keys and duplicate edges', () => {
    const base = loadExampleFlow(EXAMPLE_FLOW_PATHS[0]);
    const flow = { ...base, nodes: [...base.nodes, { id: '__proto__', type: 'noop' }], ui: { direction: 'right' as const, positions: JSON.parse('{"__proto__":{"x":10,"y":20}}') } };
    const { nodes, edges } = flowToReactFlow(flow);
    expect(nodes[0]?.deletable).toBe(false);
    expect(nodes.find(node => node.id === '__proto__')?.position).toEqual({ x: 10, y: 20 });
    const restored = reactFlowToFlow(nodes, [...edges, { ...edges[0]!, id: 'duplicate' }], flow, { persistPositions: true });
    expect(restored.edges).toHaveLength(edges.length);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    expect(Object.hasOwn(restored.ui?.positions ?? {}, '__proto__')).toBe(true);
  });
});
